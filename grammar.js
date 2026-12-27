const missingParts = [
  "value",
  "name_separator",
  "object_close",
  "array_close",
  "string_close",
  "digits",
];
const tokenIssues = [
  ...missingParts.flatMap((part) => [
    [`invalid_missing_${part}`, "invalid_syntax", `missing_${part}`],
    [`incomplete_missing_${part}`, "incomplete_syntax", `missing_${part}`],
  ]),
  ["incomplete_missing_member", "incomplete_syntax", "missing_member"],
  ["invalid_missing_member_name", "invalid_syntax", "missing_member_name"],
  ["missing_object_separator", "invalid_syntax", "missing_value_separator"],
  ["missing_array_separator", "invalid_syntax", "missing_value_separator"],
  ["invalid_value", "invalid_syntax", "invalid_value"],
  ["incomplete_value", "incomplete_syntax", "invalid_value"],
  ["invalid_character", "invalid_syntax", "invalid_character"],
  ["invalid_string_character", "invalid_syntax", "invalid_character"],
  ["invalid_control_character", "invalid_syntax", "invalid_character"],
  ["extra_comma", "invalid_syntax", "unexpected_separator", ","],
  ["plus", "invalid_syntax", "invalid_number", "+"],
  ["invalid_int", "invalid_syntax", "invalid_number"],
  ["invalid_frac", "invalid_syntax", "invalid_number"],
  ["invalid_exp", "invalid_syntax", "invalid_number"],
  ["invalid_encoding", "invalid_syntax", "invalid_encoding"],
  ["invalid_word_prefix", "invalid_syntax", "invalid_value"],
];
const tokens = [
  "number_start",
  "number_end",
  "unescaped",
  "digit",
  "integer_digits",
  "hexdig",
  "true",
  "false",
  "null",
  "minus",
  "escape_start",
  "invalid_escape_start",
  "incomplete_escape_start",
  "undecodable_escape_start",
  "bad_escape_character",
  "bad_escape_end",
  "comma",
  "name_separator",
  "invalid_zero_suffix_end",
  "undecodable_word_prefix",
  "undecodable_member_name_prefix",
  "word_fragment",
  "word_end",
  "member_value_start",
  "bare_member_name",
  "member_name_end",
  "unexpected_value_end",
  "container_end",
  ...tokenIssues.map(([token]) => token),
  "error_sentinel",
];

const rules = {};
function defineIssue(id, outcome, reason, source) {
  rules[`${id}_source`] = source;
  rules[`${id}_outcome`] = ($) => alias($[`${id}_source`], $[reason]);
  rules[`${id}_issue`] = ($) => alias($[`${id}_outcome`], $[outcome]);
}
const issue = ($, id) =>
  field("issue", alias($[`${id}_issue`], $.syntax_issue));
const absent = ($, part) =>
  choice(
    issue($, `invalid_missing_${part}`),
    issue($, `incomplete_missing_${part}`),
  );
const digit = ($) => alias($._digit, $.digit);
const hexdig = ($) => alias($._hexdig, $.hexdig);
const value = ($, context) => alias($[`value_${context}`], $.value);
const memberGap = ($, ...others) =>
  repeat(
    choice(
      $._ws,
      issue($, "invalid_control_character"),
      issue($, "invalid_encoding"),
      ...others,
    ),
  );
const gap = ($) => memberGap($, issue($, "invalid_character"));
const digitItem = ($, part) =>
  choice(digit($), issue($, `invalid_${part}`), issue($, "invalid_encoding"));
const escapePrefix = ($) => choice("\\", seq("\\u", optional(hexdig($))));
const containerContext = (kind, context) =>
  context === "root" || context === kind ? kind : "both";
const nonString = ($, context) =>
  choice(
    $.number,
    alias($._true, "true"),
    alias($._false, "false"),
    alias($._null, "null"),
    alias($[`array_${containerContext("array", context)}`], $.array),
    alias($[`object_${containerContext("object", context)}`], $.object),
    issue($, "invalid_value"),
    issue($, "incomplete_value"),
  );

for (const [token, outcome, reason, leaf] of tokenIssues) {
  defineIssue(token, outcome, reason, ($) =>
    leaf ? alias($[`_${token}`], leaf) : $[`_${token}`],
  );
}
defineIssue("invalid_zero_suffix", "invalid_syntax", "invalid_number", ($) =>
  seq(repeat1(choice(digit($), $._invalid_int)), $._invalid_zero_suffix_end),
);
for (const kind of ["invalid", "incomplete"]) {
  defineIssue(`${kind}_escape`, `${kind}_syntax`, "invalid_escape", ($) =>
    seq(
      $[`_${kind}_escape_start`],
      escapePrefix($),
      optional($._bad_escape_character),
      $._bad_escape_end,
    ),
  );
}
defineIssue("unexpected_root", "invalid_syntax", "unexpected_value", ($) =>
  value($, "root"),
);

for (const context of ["root", "array", "object", "both"]) {
  rules[`value_${context}`] = ($) =>
    choice($.string, nonString($, context), $._undecodable_word);
}

for (const context of ["object", "both"]) {
  const nonStringValue = ($) => alias($[`non_string_${context}`], $.value);
  rules[`non_string_${context}`] = ($) => nonString($, context);
  defineIssue(
    `unexpected_${context}`,
    "invalid_syntax",
    "unexpected_value",
    ($) =>
      choice(
        seq(nonStringValue($), $._unexpected_value_end),
        alias($.undecodable_value, $.value),
      ),
  );
  defineIssue(
    `invalid_name_${context}`,
    "invalid_syntax",
    "invalid_member_name",
    ($) =>
      choice(
        seq(nonStringValue($), $._member_name_end),
        seq($._undecodable_member_name_prefix, $._undecodable_word_tail),
        $._bare_member_name,
      ),
  );
  rules[`member_${context}`] = ($) => {
    const colon = alias($._name_separator, ":");
    return seq(
      choice(
        seq(
          field("name", $.string),
          memberGap($),
          choice(colon, absent($, "name_separator")),
        ),
        seq(issue($, `invalid_name_${context}`), memberGap($), colon),
        seq(issue($, "invalid_missing_member_name"), colon),
      ),
      memberGap($),
      choice(
        seq($._member_value_start, field("value", value($, context))),
        absent($, "value"),
      ),
    );
  };
}

const containers = {
  array: { open: "[", close: "]", missing: "value", item: value },
  object: {
    open: "{",
    close: "}",
    missing: "member",
    item: ($, context) =>
      choice(
        alias($[`member_${context}`], $.member),
        issue($, `unexpected_${context}`),
      ),
  },
};
for (const [kind, { open, close, missing, item }] of Object.entries(
  containers,
)) {
  for (const context of [kind, "both"]) {
    // _container_end only speeds up nested edits, so it must stay optional.
    const closing = ($) =>
      choice(
        seq(close, optional($._container_end)),
        issue($, `incomplete_missing_${kind}_close`),
        ...(context === "both"
          ? [issue($, `invalid_missing_${kind}_close`)]
          : []),
      );
    rules[`${kind}_${context}`] = ($) =>
      seq(
        open,
        repeat($._surplus_comma),
        gap($),
        choice(closing($), $[`_${kind}_${context}_items`]),
      );
    rules[`_${kind}_${context}_items`] = ($) =>
      seq(
        item($, context),
        repeat($[`_${kind}_${context}_next`]),
        repeat($._surplus_comma),
        gap($),
        closing($),
      );
    rules[`_${kind}_${context}_next`] = ($) =>
      seq(
        gap($),
        choice(
          seq(
            alias($._comma, ","),
            repeat($._surplus_comma),
            gap($),
            choice(item($, context), issue($, `incomplete_missing_${missing}`)),
          ),
          seq(issue($, `missing_${kind}_separator`), item($, context)),
        ),
      );
  }
}

export default grammar({
  name: "json",
  extras: () => [],
  externals: ($) => tokens.map((token) => $[`_${token}`]),
  rules: {
    json_text: ($) =>
      seq(
        gap($),
        choice(value($, "root"), issue($, "incomplete_missing_value")),
        repeat($._extra_value),
        gap($),
      ),
    _extra_value: ($) => seq(gap($), issue($, "unexpected_root")),
    _surplus_comma: ($) => seq(gap($), issue($, "extra_comma")),
    _ws: () => /[ \t\r\n]+/,
    undecodable_value: ($) => $._undecodable_word,
    _undecodable_word: ($) =>
      seq(
        choice($._undecodable_word_prefix, issue($, "invalid_word_prefix")),
        $._undecodable_word_tail,
      ),
    _undecodable_word_tail: ($) =>
      seq(
        issue($, "invalid_encoding"),
        repeat(choice($._word_fragment, issue($, "invalid_encoding"))),
        $._word_end,
      ),
    string: ($) =>
      seq(
        '"',
        repeat($._string_issue),
        repeat($.char),
        choice('"', absent($, "string_close")),
      ),
    _string_issue: ($) =>
      seq(
        repeat($.char),
        choice(
          issue($, "invalid_string_character"),
          issue($, "invalid_encoding"),
        ),
      ),
    char: ($) =>
      choice(
        alias($._unescaped, $.unescaped),
        seq($._escape_start, choice(/\\["\\/bfnrt]/, seq("\\u", hexdig($)))),
        issue($, "invalid_escape"),
        issue($, "incomplete_escape"),
        seq(
          $._undecodable_escape_start,
          escapePrefix($),
          issue($, "invalid_encoding"),
        ),
      ),
    number: ($) =>
      seq(
        $._number_start,
        optional(choice(alias($._minus, "-"), issue($, "plus"))),
        choice(
          $.int,
          seq(
            repeat1(
              choice(issue($, "invalid_int"), issue($, "invalid_encoding")),
            ),
            optional($.int),
          ),
          absent($, "digits"),
        ),
        optional($.frac),
        optional($.exp),
        $._number_end,
      ),
    int: ($) =>
      choice(
        seq(
          "0",
          repeat(
            choice(
              issue($, "invalid_zero_suffix"),
              issue($, "invalid_encoding"),
            ),
          ),
        ),
        seq(alias($._integer_digits, $.digit), repeat(digitItem($, "int"))),
      ),
    frac: ($) =>
      seq(".", choice(repeat1(digitItem($, "frac")), absent($, "digits"))),
    exp: ($) =>
      seq(
        $.e,
        optional(choice(alias($._plus, "+"), alias($._minus, "-"))),
        choice(repeat1(digitItem($, "exp")), absent($, "digits")),
      ),
    e: () => token(choice("e", "E")),
    ...rules,
  },
});

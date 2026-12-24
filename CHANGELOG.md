# Changelog

The JavaScript and Python packages have the same version when they give the same answers.

## Unreleased

- `unique` and `exists` work from the browser: `BackendDatabase` in the JavaScript package sends the questions, and `answer` in both packages
  answers those that the rules ask, and no others.
- `FunctionDatabase` answers from your own functions instead of a database.
- Fixed: some numbers with decimals were cut to 14 digits instead of rounded, so `84.16` was read as `84.159999999999`. Rules such as
  `decimal`, `multiple_of`, `in`, `min` and `max` could refuse them. Python was right.
- Fixed: a date with `am` or `pm` and then a comma or a zone without a space, such as `March 3, 2026 10:00 pm,`, passed. PHP refuses it.
- Fixed: a message with the value of another field, such as `lte:max_qty` or `required_if:type,1`, had the full text of that field. One
  long text and many wrong list elements could fill the memory. Now the data is refused with a `DataError` when the messages of a run
  repeat more than 10,000,000 characters of such texts, not counting the first 200 in each message.
- Fixed: a rule such as `required_if:type,company` read a long text in `type` again for every list element, so a request of 1 MB could
  take minutes. The text is now read once. Answers and messages are the same.
- Fixed: the same for `gt`, `gte`, `lt`, `lte`, the date rules and `unique` with an ID from another field, such as `lte:max_qty`,
  `after:start` and `unique:users,email,[id]`. The database still gets the full ID with each question, so limit its length first.
- Fixed: the texts for `1` and `0` in `values` now also stand for `true` and `false`, as in Laravel. The message had the word `true`.
- New: names with `*` may stand for at most 100,000 places in the data. More give a `DataError`, because a small request with a long list
  could fill the memory. The option `maxFields` changes the limit. The names of these places also have a limit: 100 times as many
  characters.
- Changed: `unique` and `exists` ask nothing about the elements of a list that has already failed a rule, such as `max:100`. Laravel does
  ask.
- Fixed: `validated` had all keys of an `array` field, also unchecked ones, when the data had none of the children with rules. Now the
  field is empty then. Laravel returns all keys.
- Fixed: `regex` and `not_regex` with lookaround read the rest of the text again at each position. That was slow, and some long texts
  failed both rules.
- Fixed: `clean` with `except` was slow for many texts at a deep place in the data.
- Changed: better built-in messages. `url` shows an address with a protocol that the rule allows, also as `:example` in your own messages.
  `array` says that an object is fine too, and `present` reads well for names in the plural.
- `answer` refuses a question with more values than `maxFields`.
- Fixed: a rule of your own that replaces `unique` or `exists` did not run when an earlier rule of the field had failed.

## 0.1.0 (2026-12-19)

First version.

- Laravel's validation rules, for a plain object. File rules, and rules that need a Laravel app or the network, are not included.
- Text is trimmed and empty text becomes null before the rules run, as in a Laravel app.
- Messages in English and Brazilian Portuguese, with plural forms and your own languages.
- Your own rules, and adapters for `unique` and `exists`.

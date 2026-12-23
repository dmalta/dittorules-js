# Changelog

The JavaScript and Python packages have the same version when they give the same answers.

## Unreleased

- `unique` and `exists` work from the browser: `BackendDatabase` in the JavaScript package sends the questions, and `answer` in both packages
  answers those that the rules ask, and no others.
- `FunctionDatabase` answers from your own functions instead of a database.
- Fixed: some numbers with decimals were cut to 14 digits instead of rounded, so `84.16` was read as `84.159999999999`. Rules such as
  `decimal`, `multiple_of`, `in`, `min` and `max` could refuse them. Python was right.
- Fixed: a date with `am` or `pm` and then a comma or a zone without a space, such as `March 3, 2026 10:00 pm,`, passed. PHP refuses it.

## 0.1.0 (2026-12-19)

First version.

- Laravel's validation rules, for a plain object. File rules, and rules that need a Laravel app or the network, are not included.
- Text is trimmed and empty text becomes null before the rules run, as in a Laravel app.
- Messages in English and Brazilian Portuguese, with plural forms and your own languages.
- Your own rules, and adapters for `unique` and `exists`.

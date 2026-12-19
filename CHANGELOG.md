# Changelog

The JavaScript and Python packages have the same version when they give the same answers.

## 0.1.0 (2026-12-19)

First version.

- Laravel's validation rules, for a plain object. File rules, and rules that need a Laravel app or the network, are not included.
- Text is trimmed and empty text becomes null before the rules run, as in a Laravel app.
- Messages in English and Brazilian Portuguese, with plural forms and your own languages.
- Your own rules, and adapters for `unique` and `exists`.

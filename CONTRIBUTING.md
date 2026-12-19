# Contributing

This package has a [twin in Python](https://github.com/dmalta/dittorules-py), and both must give the same answer for the same rules and data.

- The fixtures in `test/fixtures` define behavior. They come from real Laravel and are the same files in both packages. Please do not edit
  them here: describe the case in an issue, with the rules, the data and the answer you expect.
- A change in behavior must land in both languages. A pull request for one of them is welcome, and we carry it over before a release.
- `src/shared` and `test/fixtures` are copies, made by a script.
- Run the tests with `npm test`.

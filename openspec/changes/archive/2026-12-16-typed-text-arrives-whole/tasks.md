## 1. Typed text arrives whole
- [x] 1.1 Android `enterText`: text over 40 characters is set with ACTION_SET_TEXT in an empty field, pasted (API 24+) otherwise; the typed text is not logged
- [x] 1.2 Android `repairTypedText`: on the field focused before typing, set a cut-off text whole; report a declared length limit, with counts
- [x] 1.3 Sample app: a 6-character `code` field; on-device test for long text and the length limit; source checks

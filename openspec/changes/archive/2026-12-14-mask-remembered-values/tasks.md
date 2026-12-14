## 1. Mask remembered values
- [x] 1.1 `TestMemory.redact`: every stored value (3+ characters, NFC/NFD forms, replaced values) to its placeholder, longest first, placeholder tokens kept whole
- [x] 1.2 `runTest`: scrub is the vault's then memory's, with or without a vault; agent events and step results of a memory test are redacted
- [x] 1.3 `readText`: no screen text in messages
- [x] 1.4 Tests: no reported result, record or event holds a remembered value, with and without a vault

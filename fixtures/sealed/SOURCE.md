# fixtures/sealed — where these files come from

Sealed spans and log records written by the two sealers, and the test vector for the encryption
they use. The opening step (`src/sealed/`) is tested against them. They are copied verbatim, as
the specification's schemas are, and are not generated in this repository: this tool opens and
never seals.

| What | From |
|---|---|
| `python/*.json`, `js/*.json`, `test-keys.json` | `format/samples/` of the sealers' repository, `sessionist/seal` |
| `rfc9180-x25519-sha256-aes256gcm.json` | `js/test/vectors/` of the same repository, itself from the HPKE test vectors published with RFC 9180 |

- Release: the tags `python-v0.1.0` and `js-v0.1.0` of that repository, which hold the same files
- Format: version 1, `format/README.md` in that repository

Each sample holds one span or log record as an exporter received it after sealing (`sealed`, in
OTLP's JSON encoding) and the bundle an opener must get back from it (`bundle`, or `null` where
the sealer had no key and removed the content). The two directories were written from the same
input by the Python sealer and the JavaScript sealer.

`test-keys.json` holds the key pair every sample was sealed to. The keys are public. Nothing
real is ever sealed to them.

A sealer makes a new ephemeral key every time it seals, so these files cannot be regenerated
byte for byte, which is why they are vendored and not part of the spec corpus. To update them,
copy the directory again at a newer release and change the tags above.

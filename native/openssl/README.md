# Bundled OpenSSL

Prebuilt OpenSSL 3.5.2 for Android keybox chain validation.

- Upstream project: https://github.com/KOWX712/openssl-static-build
- Release: `openssl-3.5.2`
- Asset: `https://github.com/KOWX712/openssl-static-build/releases/download/openssl-3.5.2/openssl-android.tar.gz`
- Upstream asset SHA-256: `a3b81ce1df6af3f1e8837c07953fa7fb3927f44654fc562803bddc6c1e40f7b8`
- License: Apache License 2.0 (see `LICENSE`, pure OpenSSL 3.5.2)

The upstream binaries are UPX-packed Android PIE executables. The files in
`prebuilt/` are the `upx -d` payloads (UPX 4.22), byte-identical after
decompression, so each OpenSSL invocation does not pay the UPX unpack cost.
They are dynamically linked only against Android bionic `libc.so` and
`libdl.so` with `/system/bin/linker64` (or `linker` for armv7), minimum Android
API 29 (Android 10). They are not Linux desktop/static binaries.

SHA-256 of the files in `prebuilt/`:

- `arm64-v8a/openssl`: `8c4d5a0dbdbd555f6ba4ffdeaa85a0112356cdd5cc81ad67f04960f1b9500d10`
- `armeabi-v7a/openssl`: `701d2bf4ce38f308cd4106e73b96f51682eb9aec224e4ababa2a59f0b92df9a1`

`build.sh` verifies both hashes before staging. On device, `doctor.sh` uses
`bin/<abi>/openssl` when present and falls back to the system `openssl` command.

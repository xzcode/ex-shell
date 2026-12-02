# EX Shell naming and compatibility

The repository is now https://github.com/xzcode/ex-shell and the application display name is **EX Shell** (previously Shell EX). New installer filenames use `EX-Shell_`; historical releases keep their original files and checksums. The application identifier `com.xzcode.shell-ex`, existing database filename, internal crate/package names, persisted preference keys, credential encryption constants, backup format and pinned EX Brand V1.0 artwork remain unchanged intentionally. These identifiers are compatibility contracts, not public brand copy. Do not mass-replace them or users may lose access to existing settings or encrypted credentials.

Update an existing Git checkout with `git remote set-url origin https://github.com/xzcode/ex-shell.git`.

The v0.4.23 workbench fixes are integrated in the same development branch. Publication remains gated by exact-source CI and native packaging; a source commit is not itself a published release.

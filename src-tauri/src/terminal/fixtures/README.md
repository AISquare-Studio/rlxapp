Test data, not code.

`home-rule.json` is a byte-for-byte copy of rlx's `rlxd/tests/fixtures/home-rule.json`
(AISquare-Studio/rlx at 6a989231b31fc652a20748021aaf808c81cf51ff, the rev
src-tauri/Cargo.toml pins rlxd-client to and ci.yml names as `RLXD_REV`). It is the table of
where the rlx home is that rlx's own rule and rlxd-client's are held to; home.rs's tests hold
the app's resolver to it too. CI fails unless it is rlx's file at `RLXD_REV` and this README
names that rev, so a re-pin copies it again and names the new rev above: don't edit the table
here.

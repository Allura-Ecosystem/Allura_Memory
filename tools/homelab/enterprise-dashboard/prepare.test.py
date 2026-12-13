"""Exercise preparation on copies of a pristine archive, without dependencies."""
from pathlib import Path
import shutil
import sys
import tempfile

from prepare import prepare


def check(source):
    with tempfile.TemporaryDirectory() as folder:
        export = Path(folder).resolve()
        root = export / "foundation"
        shutil.copytree(source, root, ignore=shutil.ignore_patterns("node_modules"), symlinks=True)
        shutil.copytree(source.parent / "public/brand", export / "public/brand", symlinks=True)

        def snapshot():
            return {file.name: file.read_bytes() for file in (root / "ui").iterdir()}

        def refused(case):
            before = snapshot()
            try:
                prepare(root)
            except SystemExit as error:
                assert "Unrecognized pilot input" in str(error) or "Unexpected link" in str(error)
            else:
                raise AssertionError("accepted " + case)
            assert snapshot() == before, "partial write: " + case
            print("PASS refused", case, "before changes")

        for path in [root / "ui/local-account.tsx", root / "ui/style.css",
                     root / "ui/local-memories.tsx", root / "ui/workspace-knowledge.tsx",
                     root / "src/local-account-view.ts", root / "bun.lock",
                     export / "public/brand/allura-lettermark-al-figma.png"]:
            original = path.read_bytes()
            path.write_bytes(original + b" ")
            refused(path.name)
            path.write_bytes(original)
        extra = root / "ui/unexpected.tsx"
        extra.touch()
        refused("unrecognized module")
        extra.unlink()
        link = root / "ui/main.tsx"
        target = export / "outside.tsx"
        link.rename(target)
        link.symlink_to(target)
        refused("linked module")
        link.unlink()
        target.rename(link)
        original = snapshot()
        prepare(root)
        prepared = snapshot()
        assert original.keys() == prepared.keys()
        changed = {name for name, data in prepared.items() if original[name] != data}
        assert changed == {"main.tsx", "local-account.tsx"}
        assert b"new CSSStyleSheet()" in prepared["local-account.tsx"]
        assert b"const SavedNotes=" in prepared["local-account.tsx"]
        print("PASS only main.tsx and local-account.tsx changed")
        refused("already prepared input")


if __name__ == "__main__":
    check(Path(sys.argv[1]).resolve())

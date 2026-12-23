import io
import logging
import re
import subprocess
import sys
from pathlib import Path


READY_MARKER = ".venv\\.livetranslate-ready"


def _read(path: str) -> str:
    return Path(path).read_text(encoding="utf-8").lower()


def test_source_launcher_rejects_an_incomplete_environment():
    launcher = _read("start.bat")

    assert READY_MARKER in launcher
    assert "setup is incomplete" in launcher


def test_install_and_update_only_mark_verified_environments_ready():
    installer = _read("install.ps1")
    updater = _read("update.bat")

    assert READY_MARKER in installer
    assert installer.rindex("set-content -literalpath $readymarker") > installer.rindex(
        "pip check"
    )
    assert updater.rindex(f'> "{READY_MARKER}" echo') > updater.rindex("pip check")


def test_portable_launcher_repairs_interrupted_bootstraps():
    builder = _read("build_release.ps1")

    assert READY_MARKER in builder
    assert "--allow-existing" in builder
    assert "pip check --python $py" in builder
    assert builder.rindex("set-content -literalpath $ready") > builder.rindex(
        "pip check --python $py"
    )


def test_launchers_default_to_pythonw_with_console_fallback():
    for path in ("start.bat", "build_release.ps1"):
        content = _read(path)
        assert 'cd /d "%~dp0" || exit /b 1' in content
        assert 'if not exist "main.py"' in content
        assert 'start "" ".venv\\scripts\\pythonw.exe" main.py' in content
        assert "if errorlevel 1 goto console" in content
        assert 'if /i "%~1"=="--console" goto console' in content
        assert ".venv\\scripts\\python.exe main.py" in content
        assert 'set "exit_code=%errorlevel%"' in content
        assert "exit /b %exit_code%" in content


def test_start_bat_returns_nonzero_when_main_missing(tmp_path):
    if sys.platform != "win32":
        return
    launcher = tmp_path / "start.bat"
    launcher.write_text(Path("start.bat").read_text(encoding="utf-8"), encoding="ascii")
    proc = subprocess.run(
        ["cmd.exe", "/c", str(launcher)],
        cwd=str(tmp_path),
        input="\n",
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert proc.returncode == 1
    assert "main.py not found" in proc.stdout.lower()


def test_start_bat_handles_parenthesized_directory_without_main(tmp_path):
    if sys.platform != "win32":
        return
    work_dir = tmp_path / "livetranslate(test)"
    work_dir.mkdir()
    launcher = work_dir / "start.bat"
    launcher.write_text(Path("start.bat").read_text(encoding="utf-8"), encoding="ascii")
    proc = subprocess.run(
        ["cmd.exe", "/c", "start.bat"],
        cwd=str(work_dir),
        input="\n",
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert proc.returncode == 1
    assert "main.py not found" in proc.stdout.lower()
    assert proc.stderr == ""


def test_start_bat_handles_parenthesized_directory_with_main(tmp_path):
    if sys.platform != "win32":
        return
    work_dir = tmp_path / "livetranslate(test)"
    work_dir.mkdir()
    (work_dir / "main.py").write_text("", encoding="utf-8")
    launcher = work_dir / "start.bat"
    launcher.write_text(Path("start.bat").read_text(encoding="utf-8"), encoding="ascii")
    proc = subprocess.run(
        ["cmd.exe", "/c", "start.bat"],
        cwd=str(work_dir),
        input="\n",
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert proc.returncode == 1
    assert "virtual environment not found" in proc.stdout.lower()
    assert proc.stderr == ""


def test_portable_start_bat_handles_parenthesized_directory_without_main(tmp_path):
    if sys.platform != "win32":
        return
    builder = Path("build_release.ps1").read_bytes().decode("utf-8-sig")
    match = re.search(r"\$StartBat = @'\r?\n(.*?)\r?\n'@", builder, re.DOTALL)
    assert match is not None
    work_dir = tmp_path / "livetranslate(test)"
    work_dir.mkdir()
    launcher = work_dir / "start.bat"
    launcher.write_text(match.group(1) + "\n", encoding="ascii")
    proc = subprocess.run(
        ["cmd.exe", "/c", "start.bat"],
        cwd=str(work_dir),
        input="\n",
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert proc.returncode == 1
    assert "main.py not found" in proc.stdout.lower()
    assert proc.stderr == ""


def test_main_ensure_stdio_redirects_none_streams_idempotently(monkeypatch):
    import main as main_module

    orig_out, orig_err = sys.stdout, sys.stderr
    created = []
    try:
        monkeypatch.setattr(sys, "stdout", None)
        monkeypatch.setattr(sys, "stderr", None)
        assert main_module._ensure_stdio() is False
        assert sys.stdout is not None and sys.stderr is not None
        first_out, first_err = sys.stdout, sys.stderr
        created.extend([first_out, first_err])
        # Second call stays False (windowless) without opening extra handles.
        assert main_module._ensure_stdio() is False
        assert sys.stdout is first_out and sys.stderr is first_err
        sys.stdout.write("ok\n")
        sys.stderr.write("err\n")
    finally:
        for stream in created:
            if stream not in (orig_out, orig_err):
                stream.close()

    buffer = io.StringIO()
    monkeypatch.setattr(sys, "stdout", buffer)
    monkeypatch.setattr(sys, "stderr", buffer)
    assert main_module._ensure_stdio() is True
    assert sys.stdout is buffer
    assert sys.stderr is buffer


def test_main_guards_imports_after_ensure_stdio():
    src = Path("main.py").read_text(encoding="utf-8")
    assert src.index("_ensure_stdio()") < src.index("import torch")
    assert src.index("_WINDOWLESS") < src.index("_ensure_stdio()")


def test_gitignore_and_release_builder_protect_privacy_and_permissions():
    gitignore = Path(".gitignore").read_text(encoding="utf-8")
    assert "/.agent-bridge/" in gitignore
    assert "/user_settings.tmp" in gitignore

    builder_bytes = Path("build_release.ps1").read_bytes()
    assert builder_bytes.startswith(b"\xef\xbb\xbf")
    builder = builder_bytes.decode("utf-8-sig")
    for req in (
        "edge_tab_extension\\permissions.html",
        "edge_tab_extension\\permissions.js",
        ".agent-bridge",
        "user_settings.tmp",
        "user_settings.json",
    ):
        assert req in builder


def test_asr_worker_setup_logging_handles_windowless_stdio(monkeypatch):
    import asr_worker

    root = logging.getLogger()
    lt_logger = logging.getLogger("LiveTranslate")
    saved_handlers = list(root.handlers)
    saved_level = root.level
    saved_lt_level = lt_logger.level
    orig_out, orig_err = sys.stdout, sys.stderr
    created = []
    try:
        for handler in saved_handlers:
            root.removeHandler(handler)
        monkeypatch.setattr(sys, "stdout", None)
        monkeypatch.setattr(sys, "stderr", None)

        asr_worker._setup_logging()

        assert sys.stdout is not None and sys.stderr is not None
        created.extend([sys.stdout, sys.stderr])
        sys.stdout.write("worker-ok\n")
        sys.stderr.write("worker-err\n")
        assert len(root.handlers) == 1
        assert isinstance(root.handlers[0], logging.NullHandler)
    finally:
        for stream in created:
            if stream not in (orig_out, orig_err):
                stream.close()
        for handler in list(root.handlers):
            root.removeHandler(handler)
        for handler in saved_handlers:
            root.addHandler(handler)
        root.setLevel(saved_level)
        lt_logger.setLevel(saved_lt_level)

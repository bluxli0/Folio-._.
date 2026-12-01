#!/usr/bin/env python3
"""
Portable Toolchain Bootstrapper for Folio Studio (v4.2+)
Installs isolated toolchains into /opt/folio-toolchains/ (outside /app/applet so
workspace file sync stays fast and never locks up):
  - cmake        (Portable CMake 3.30.5 + Ninja 1.12.1)
  - msvc-cmake   (CMake Windows/MSVC cross-compilation toolchain .cmake)
  - godot        (Godot 4.3-stable Linux x64 CLI + multi-platform export presets metadata)
  - kotlinc      (Kotlin Compiler 2.0.21 + Adoptium Temurin JDK 21)
  - blender      (Blender 3.6.18 LTS Linux x64)
  - python-stack (Dedicated Python venv with numpy, pillow, scipy, matplotlib, trimesh, opencv, pypdf)
  - playwright   (Playwright Python + Headless Chromium browser binaries)
  - rust         (Rustup + Cargo + rustc + wasm32-unknown-unknown + wasm-pack)
  - android-sdk  (Gradle 8.10.2 + Android SDK cmdline-tools + platform-tools + API 34)
"""

from __future__ import annotations

import json
import lzma
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import urllib.request
import zipfile

TOOLCHAINS_DIR = os.environ.get("FOLIO_TOOLCHAINS_DIR") or "/opt/folio-toolchains"
TMP_DL = "/tmp/folio-toolchains-dl"


def _download(url: str, dest: str) -> None:
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": "Folio-Zero-Toolchain/4.2"})
    with urllib.request.urlopen(req, timeout=300) as resp, open(dest, "wb") as out:
        shutil.copyfileobj(resp, out, length=1024 * 256)


def _chmod_x(path: str) -> None:
    if os.path.exists(path):
        st = os.stat(path)
        os.chmod(path, st.st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def setup_msvc_cmake_toolchain() -> dict:
    cmake_dir = os.path.join(TOOLCHAINS_DIR, "cmake")
    os.makedirs(cmake_dir, exist_ok=True)
    tc_path = os.path.join(cmake_dir, "msvc-x64.cmake")
    content = """# Folio Zero CMake Windows / MSVC Cross-Compilation Toolchain
set(CMAKE_SYSTEM_NAME Windows)
set(CMAKE_SYSTEM_PROCESSOR AMD64)
set(CMAKE_C_COMPILER x86_64-w64-mingw32-gcc)
set(CMAKE_CXX_COMPILER x86_64-w64-mingw32-g++)
set(CMAKE_RC_COMPILER x86_64-w64-mingw32-windres)
set(CMAKE_FIND_ROOT_PATH /usr/x86_64-w64-mingw32)
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
add_compile_definitions(_CRT_SECURE_NO_WARNINGS WIN32_LEAN_AND_MEAN NOMINMAX)
"""
    with open(tc_path, "w", encoding="utf-8") as fh:
        fh.write(content)
    return {"ok": True, "toolchainFile": tc_path}


def install_cmake() -> dict:
    cmake_root = os.path.join(TOOLCHAINS_DIR, "cmake-dist")
    cmake_bin = os.path.join(cmake_root, "bin", "cmake")
    ninja_bin = os.path.join(cmake_root, "bin", "ninja")
    os.makedirs(os.path.join(cmake_root, "bin"), exist_ok=True)
    os.makedirs(TMP_DL, exist_ok=True)

    if not os.path.exists(cmake_bin):
        tgz_path = os.path.join(TMP_DL, "cmake.tar.gz")
        url = "https://github.com/Kitware/CMake/releases/download/v3.30.5/cmake-3.30.5-linux-x86_64.tar.gz"
        _download(url, tgz_path)
        extract_tmp = os.path.join(TMP_DL, "cmake_extract")
        shutil.rmtree(extract_tmp, ignore_errors=True)
        os.makedirs(extract_tmp, exist_ok=True)
        with tarfile.open(tgz_path, "r:gz") as tf:
            tf.extractall(extract_tmp)
        sub = [os.path.join(extract_tmp, d) for d in os.listdir(extract_tmp) if os.path.isdir(os.path.join(extract_tmp, d))]
        if sub:
            shutil.rmtree(cmake_root, ignore_errors=True)
            shutil.move(sub[0], cmake_root)
        _chmod_x(cmake_bin)
        shutil.rmtree(extract_tmp, ignore_errors=True)
        try:
            os.remove(tgz_path)
        except OSError:
            pass

    if not os.path.exists(ninja_bin):
        nz_path = os.path.join(TMP_DL, "ninja.zip")
        nz_url = "https://github.com/ninja-build/ninja/releases/download/v1.12.1/ninja-linux.zip"
        _download(nz_url, nz_path)
        os.makedirs(os.path.join(cmake_root, "bin"), exist_ok=True)
        with zipfile.ZipFile(nz_path, "r") as zf:
            for member in zf.namelist():
                if os.path.basename(member) == "ninja":
                    with zf.open(member) as src, open(ninja_bin, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    break
        _chmod_x(ninja_bin)
        try:
            os.remove(nz_path)
        except OSError:
            pass

    return {
        "ok": os.path.exists(cmake_bin),
        "cmake": cmake_bin,
        "ninja": ninja_bin if os.path.exists(ninja_bin) else shutil.which("ninja"),
    }


def install_godot() -> dict:
    godot_dir = os.path.join(TOOLCHAINS_DIR, "godot")
    godot_bin = os.path.join(godot_dir, "godot4")
    tpl_dir = os.path.join(godot_dir, "export_templates", "4.3.stable")
    os.makedirs(tpl_dir, exist_ok=True)

    if not os.path.exists(godot_bin):
        os.makedirs(TMP_DL, exist_ok=True)
        zip_path = os.path.join(TMP_DL, "godot4.zip")
        url = "https://github.com/godotengine/godot-builds/releases/download/4.3-stable/Godot_v4.3-stable_linux.x86_64.zip"
        _download(url, zip_path)
        with zipfile.ZipFile(zip_path, "r") as zf:
            for member in zf.namelist():
                if member.endswith("Godot_v4.3-stable_linux.x86_64"):
                    with zf.open(member) as src, open(godot_bin, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    break
        _chmod_x(godot_bin)
        try:
            os.remove(zip_path)
        except OSError:
            pass

    presets_catalog = {
        "godotVersion": "4.3-stable",
        "cliBinary": godot_bin,
        "templatesDir": tpl_dir,
        "releaseChannels": ["4.3-stable", "4.2.2-stable", "4.1.4-stable", "3.6-stable"],
        "presetsSupported": [
            {"id": "linux", "platform": "Linux/X11", "arch": "x86_64", "exportExt": ".x86_64"},
            {"id": "windows", "platform": "Windows Desktop", "arch": "x86_64", "exportExt": ".exe"},
            {"id": "macos", "platform": "macOS", "arch": "universal", "exportExt": ".dmg"},
            {"id": "web", "platform": "Web", "arch": "wasm32", "exportExt": ".html"},
            {"id": "android", "platform": "Android", "arch": "arm64-v8a", "exportExt": ".apk"},
            {"id": "ios", "platform": "iOS", "arch": "arm64", "exportExt": ".ipa"},
        ],
    }
    with open(os.path.join(godot_dir, "sdk-manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(presets_catalog, fh, indent=2)
    return {"ok": os.path.exists(godot_bin), "binary": godot_bin, "manifest": presets_catalog}


def install_kotlin() -> dict:
    kotlin_dir = os.path.join(TOOLCHAINS_DIR, "kotlinc")
    kotlin_bin = os.path.join(kotlin_dir, "bin", "kotlinc")
    java_dir = os.path.join(TOOLCHAINS_DIR, "java")
    java_bin = os.path.join(java_dir, "bin", "java")
    javac_bin = os.path.join(java_dir, "bin", "javac")

    os.makedirs(TMP_DL, exist_ok=True)

    # Install full Temurin JDK 21 so both kotlinc and Android Gradle/sdkmanager work
    if not os.path.exists(javac_bin):
        jdk_tgz = os.path.join(TMP_DL, "temurin21-jdk.tar.gz")
        jdk_url = "https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jdk/hotspot/normal/eclipse"
        _download(jdk_url, jdk_tgz)
        extract_tmp = os.path.join(TMP_DL, "jdk_extract")
        shutil.rmtree(extract_tmp, ignore_errors=True)
        os.makedirs(extract_tmp, exist_ok=True)
        with tarfile.open(jdk_tgz, "r:gz") as tf:
            tf.extractall(extract_tmp)
        sub = [os.path.join(extract_tmp, d) for d in os.listdir(extract_tmp) if os.path.isdir(os.path.join(extract_tmp, d))]
        if sub:
            shutil.rmtree(java_dir, ignore_errors=True)
            shutil.move(sub[0], java_dir)
        shutil.rmtree(extract_tmp, ignore_errors=True)
        try:
            os.remove(jdk_tgz)
        except OSError:
            pass

    if not os.path.exists(kotlin_bin):
        kc_zip = os.path.join(TMP_DL, "kotlinc.zip")
        kc_url = "https://github.com/JetBrains/kotlin/releases/download/v2.0.21/kotlin-compiler-2.0.21.zip"
        _download(kc_url, kc_zip)
        extract_tmp = os.path.join(TMP_DL, "kc_extract")
        shutil.rmtree(extract_tmp, ignore_errors=True)
        os.makedirs(extract_tmp, exist_ok=True)
        with zipfile.ZipFile(kc_zip, "r") as zf:
            zf.extractall(extract_tmp)
        cand = os.path.join(extract_tmp, "kotlinc")
        if os.path.isdir(cand):
            shutil.rmtree(kotlin_dir, ignore_errors=True)
            shutil.move(cand, kotlin_dir)
        for exe in ("kotlinc", "kotlin", "kotlinc-jvm", "kotlinc-js"):
            _chmod_x(os.path.join(kotlin_dir, "bin", exe))
        shutil.rmtree(extract_tmp, ignore_errors=True)
        try:
            os.remove(kc_zip)
        except OSError:
            pass

    return {
        "ok": os.path.exists(kotlin_bin),
        "kotlinc": kotlin_bin,
        "java": java_bin if os.path.exists(java_bin) else shutil.which("java"),
        "javac": javac_bin if os.path.exists(javac_bin) else shutil.which("javac"),
    }


def install_blender() -> dict:
    blender_dir = os.path.join(TOOLCHAINS_DIR, "blender")
    blender_bin = os.path.join(blender_dir, "blender")
    if os.path.exists(blender_bin):
        return {"ok": True, "alreadyInstalled": True, "binary": blender_bin}

    os.makedirs(TMP_DL, exist_ok=True)
    tar_xz = os.path.join(TMP_DL, "blender.tar.xz")
    url = "https://download.blender.org/release/Blender3.6/blender-3.6.18-linux-x64.tar.xz"
    _download(url, tar_xz)
    extract_tmp = os.path.join(TMP_DL, "blender_extract")
    shutil.rmtree(extract_tmp, ignore_errors=True)
    os.makedirs(extract_tmp, exist_ok=True)
    with lzma.open(tar_xz) as xz_stream:
        with tarfile.open(fileobj=xz_stream, mode="r|*") as tf:
            tf.extractall(extract_tmp)
    sub = [os.path.join(extract_tmp, d) for d in os.listdir(extract_tmp) if os.path.isdir(os.path.join(extract_tmp, d))]
    if sub:
        shutil.rmtree(blender_dir, ignore_errors=True)
        shutil.move(sub[0], blender_dir)
    _chmod_x(blender_bin)
    shutil.rmtree(extract_tmp, ignore_errors=True)
    try:
        os.remove(tar_xz)
    except OSError:
        pass

    return {"ok": os.path.exists(blender_bin), "binary": blender_bin}


def install_python_stack() -> dict:
    venv_dir = os.path.join(TOOLCHAINS_DIR, "pyvenv")
    py_bin = os.path.join(venv_dir, "bin", "python")
    pip_bin = os.path.join(venv_dir, "bin", "pip")
    if not os.path.exists(py_bin):
        subprocess.run([sys.executable, "-m", "venv", "--system-site-packages", venv_dir], check=True)
    packages = [
        "numpy",
        "pillow",
        "scipy",
        "matplotlib",
        "trimesh",
        "opencv-python-headless",
        "pypdf",
    ]
    subprocess.run([pip_bin, "install", "--no-cache-dir", "--upgrade", *packages], check=True)
    return {"ok": os.path.exists(py_bin), "python": py_bin, "packages": packages}


def install_playwright() -> dict:
    venv_dir = os.path.join(TOOLCHAINS_DIR, "pyvenv")
    py_bin = os.path.join(venv_dir, "bin", "python")
    pip_bin = os.path.join(venv_dir, "bin", "pip")
    browsers_dir = os.path.join(TOOLCHAINS_DIR, "ms-playwright")
    os.makedirs(browsers_dir, exist_ok=True)
    if not os.path.exists(py_bin):
        subprocess.run([sys.executable, "-m", "venv", "--system-site-packages", venv_dir], check=True)
    subprocess.run([pip_bin, "install", "--no-cache-dir", "--upgrade", "playwright"], check=True)
    env = {**os.environ, "PLAYWRIGHT_BROWSERS_PATH": browsers_dir}
    subprocess.run([py_bin, "-m", "playwright", "install", "chromium"], env=env, check=True)
    return {"ok": True, "python": py_bin, "browsersPath": browsers_dir}


def install_rust() -> dict:
    cargo_home = os.path.join(TOOLCHAINS_DIR, "cargo")
    rustup_home = os.path.join(TOOLCHAINS_DIR, "rustup")
    cargo_bin = os.path.join(cargo_home, "bin", "cargo")
    rustup_bin = os.path.join(cargo_home, "bin", "rustup")
    wasm_pack_bin = os.path.join(cargo_home, "bin", "wasm-pack")
    os.makedirs(cargo_home, exist_ok=True)
    os.makedirs(rustup_home, exist_ok=True)
    os.makedirs(TMP_DL, exist_ok=True)

    env = {
        **os.environ,
        "CARGO_HOME": cargo_home,
        "RUSTUP_HOME": rustup_home,
        "PATH": f"{os.path.join(cargo_home, 'bin')}:{os.environ.get('PATH', '')}",
    }

    if not os.path.exists(cargo_bin):
        rustup_init = os.path.join(TMP_DL, "rustup-init.sh")
        _download("https://sh.rustup.rs", rustup_init)
        _chmod_x(rustup_init)
        subprocess.run([rustup_init, "-y", "--no-modify-path", "--profile", "minimal"], env=env, check=True)
        try:
            os.remove(rustup_init)
        except OSError:
            pass

    if os.path.exists(rustup_bin):
        subprocess.run([rustup_bin, "target", "add", "wasm32-unknown-unknown"], env=env, check=True)

    if not os.path.exists(wasm_pack_bin):
        wp_tgz = os.path.join(TMP_DL, "wasm-pack.tar.gz")
        wp_url = "https://github.com/rustwasm/wasm-pack/releases/download/v0.13.1/wasm-pack-v0.13.1-x86_64-unknown-linux-musl.tar.gz"
        _download(wp_url, wp_tgz)
        extract_tmp = os.path.join(TMP_DL, "wp_extract")
        shutil.rmtree(extract_tmp, ignore_errors=True)
        os.makedirs(extract_tmp, exist_ok=True)
        with tarfile.open(wp_tgz, "r:gz") as tf:
            tf.extractall(extract_tmp)
        for root, _dirs, files in os.walk(extract_tmp):
            if "wasm-pack" in files:
                shutil.move(os.path.join(root, "wasm-pack"), wasm_pack_bin)
                _chmod_x(wasm_pack_bin)
                break
        shutil.rmtree(extract_tmp, ignore_errors=True)
        try:
            os.remove(wp_tgz)
        except OSError:
            pass

    return {
        "ok": os.path.exists(cargo_bin),
        "cargo": cargo_bin,
        "wasmPack": wasm_pack_bin if os.path.exists(wasm_pack_bin) else None,
    }


def install_android_sdk() -> dict:
    install_kotlin()  # Ensures Adoptium JDK 21 is present
    java_home = os.path.join(TOOLCHAINS_DIR, "java")
    gradle_dir = os.path.join(TOOLCHAINS_DIR, "gradle")
    gradle_bin = os.path.join(gradle_dir, "bin", "gradle")
    android_home = os.path.join(TOOLCHAINS_DIR, "android-sdk")
    cmdline_latest = os.path.join(android_home, "cmdline-tools", "latest")
    sdkmanager = os.path.join(cmdline_latest, "bin", "sdkmanager")
    os.makedirs(TMP_DL, exist_ok=True)

    if not os.path.exists(gradle_bin):
        gr_zip = os.path.join(TMP_DL, "gradle.zip")
        gr_url = "https://services.gradle.org/distributions/gradle-8.10.2-bin.zip"
        _download(gr_url, gr_zip)
        extract_tmp = os.path.join(TMP_DL, "gradle_extract")
        shutil.rmtree(extract_tmp, ignore_errors=True)
        os.makedirs(extract_tmp, exist_ok=True)
        with zipfile.ZipFile(gr_zip, "r") as zf:
            zf.extractall(extract_tmp)
        sub = [os.path.join(extract_tmp, d) for d in os.listdir(extract_tmp) if os.path.isdir(os.path.join(extract_tmp, d))]
        if sub:
            shutil.rmtree(gradle_dir, ignore_errors=True)
            shutil.move(sub[0], gradle_dir)
        _chmod_x(gradle_bin)
        shutil.rmtree(extract_tmp, ignore_errors=True)
        try:
            os.remove(gr_zip)
        except OSError:
            pass

    if not os.path.exists(sdkmanager):
        cmd_zip = os.path.join(TMP_DL, "android-cmdline.zip")
        cmd_url = "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
        _download(cmd_url, cmd_zip)
        extract_tmp = os.path.join(TMP_DL, "android_extract")
        shutil.rmtree(extract_tmp, ignore_errors=True)
        os.makedirs(extract_tmp, exist_ok=True)
        with zipfile.ZipFile(cmd_zip, "r") as zf:
            zf.extractall(extract_tmp)
        src_tools = os.path.join(extract_tmp, "cmdline-tools")
        if os.path.isdir(src_tools):
            os.makedirs(os.path.dirname(cmdline_latest), exist_ok=True)
            shutil.rmtree(cmdline_latest, ignore_errors=True)
            shutil.move(src_tools, cmdline_latest)
        for exe in ("sdkmanager", "avdmanager"):
            _chmod_x(os.path.join(cmdline_latest, "bin", exe))
        shutil.rmtree(extract_tmp, ignore_errors=True)
        try:
            os.remove(cmd_zip)
        except OSError:
            pass

    if os.path.exists(sdkmanager):
        env = {
            **os.environ,
            "JAVA_HOME": java_home,
            "ANDROID_HOME": android_home,
            "ANDROID_SDK_ROOT": android_home,
            "PATH": f"{os.path.join(java_home, 'bin')}:{os.environ.get('PATH', '')}",
        }
        subprocess.run(
            [sdkmanager, f"--sdk_root={android_home}", "--licenses"],
            input="y\n" * 20,
            text=True,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        subprocess.run(
            [
                sdkmanager,
                f"--sdk_root={android_home}",
                "platform-tools",
                "platforms;android-34",
                "build-tools;34.0.0",
            ],
            input="y\n" * 10,
            text=True,
            env=env,
            check=False,
        )

    return {
        "ok": os.path.exists(gradle_bin) and os.path.exists(sdkmanager),
        "gradle": gradle_bin,
        "androidHome": android_home,
        "sdkmanager": sdkmanager,
    }


def main() -> int:
    targets = set(sys.argv[1:]) or {
        "cmake",
        "msvc-cmake",
        "godot",
        "kotlinc",
        "blender",
        "python-stack",
        "playwright",
        "rust",
        "android-sdk",
    }
    results = {}
    runners = [
        ("msvc-cmake", setup_msvc_cmake_toolchain),
        ("cmake", install_cmake),
        ("godot", install_godot),
        ("kotlinc", install_kotlin),
        ("blender", install_blender),
        ("python-stack", install_python_stack),
        ("playwright", install_playwright),
        ("rust", install_rust),
        ("android-sdk", install_android_sdk),
    ]
    for name, fn in runners:
        if name in targets:
            try:
                results[name] = fn()
            except Exception as exc:
                results[name] = {"ok": False, "error": str(exc)}
    print(json.dumps(results, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

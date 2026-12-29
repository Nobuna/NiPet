#!/usr/bin/env python3
"""打包 deskPet 发布快照。

用法：python tools/pack_release.py 1.6.1
产物：releases/deskPet-v<版本>-<日期>.zip
      （同名已存在时自动加 -2 / -3 后缀，绝不覆盖历史备份）
"""
import hashlib
import os
import shutil
import sys
import zipfile
from datetime import date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 打包进来的文件（相对项目根）
INCLUDE_FILES = [
    'CHANGELOG.md',
    'README.md',
    'package.json',
    'package-lock.json',
    'preview.png',
    'before-after.png',
    '启动桌宠.bat',
]
INCLUDE_DIRS = ['src', 'assets', 'vendor', 'tools', 'docs']
INCLUDE_EXTRA = ['models/README.md']

# 明确排除的东西
# ★ `__pycache__` / `.pyc`：跑过一次 `python -m py_compile` 就会冒出来，
#   跟着 tools/ 一起被收进存档，平白多一个跟源码无关的二进制文件。
EXCLUDE_NAMES = {'node_modules', '.tmp', '.workbuddy', '.git', 'releases', '__pycache__'}
EXCLUDE_SUFFIX = ('.zip', '.log', '.pyc')


def collect():
    files = []
    for f in INCLUDE_FILES:
        p = os.path.join(ROOT, f)
        if os.path.isfile(p):
            files.append(f)
    for d in INCLUDE_DIRS:
        base = os.path.join(ROOT, d)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [x for x in dirnames if x not in EXCLUDE_NAMES]
            for fn in filenames:
                if fn.endswith(EXCLUDE_SUFFIX):
                    continue
                full = os.path.join(dirpath, fn)
                files.append(os.path.relpath(full, ROOT).replace('\\', '/'))
    for f in INCLUDE_EXTRA:
        p = os.path.join(ROOT, f)
        if os.path.isfile(p):
            files.append(f)
    return sorted(set(files))


def main():
    if len(sys.argv) < 2:
        print('用法: python tools/pack_release.py <版本号>')
        return 1
    version = sys.argv[1]
    today = date.today().strftime('%Y%m%d')
    dirname = 'deskPet-v%s' % version
    zipname = 'deskPet-v%s-%s.zip' % (version, today)
    outpath = os.path.join(ROOT, 'releases', zipname)

    files = collect()
    stage = os.path.join(ROOT, '.tmp', 'pkg' + version.replace('.', ''), dirname)
    if os.path.isdir(stage):
        shutil.rmtree(stage)
    os.makedirs(stage, exist_ok=True)

    for rel in files:
        src = os.path.join(ROOT, rel)
        dst = os.path.join(stage, dirname, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(src, dst)

    # ★ 2026-11-08：zip 是**备份**，同名不许覆盖历史快照。
    #   同一版本同一天又改了一次时，自动退到 -2 / -3 / ...，老文件原样留着。
    if os.path.exists(outpath):
        stem = zipname[:-4]
        n = 2
        while os.path.exists(os.path.join(ROOT, 'releases', '%s-%d.zip' % (stem, n))):
            n += 1
        zipname = '%s-%d.zip' % (stem, n)
        outpath = os.path.join(ROOT, 'releases', zipname)
    with zipfile.ZipFile(outpath, 'w', zipfile.ZIP_DEFLATED) as z:
        for rel in files:
            arc = dirname + '/' + rel
            z.write(os.path.join(stage, dirname, rel), arc)

    data = open(outpath, 'rb').read()
    print('产物: %s' % zipname)
    print('文件数: %d' % len(files))
    print('字节数: %d' % len(data))
    print('sha256: %s' % hashlib.sha256(data).hexdigest())
    return 0


if __name__ == '__main__':
    sys.exit(main())

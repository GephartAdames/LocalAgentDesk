#!/bin/sh
set -eu
umask 077

package_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
runtime_dir="$package_dir/.runtime"
current="$runtime_dir/rapidocr"

verify_runtime() {
  "$1" -I - <<'PY'
from importlib.metadata import version
from pathlib import Path
import sys

import onnxruntime as ort
import rapidocr

if sys.version_info[:2] != (3, 12) or version("rapidocr") != "3.10.0" or ort.__version__ != "1.32.0":
    raise SystemExit("Unexpected OCR runtime version")
models = Path(rapidocr.__file__).parent / "models"
options = ort.SessionOptions()
options.intra_op_num_threads = 1
options.inter_op_num_threads = 1
for name in ("PP-OCRv6_det_small.onnx", "ch_ppocr_mobile_v2.0_cls_mobile.onnx", "PP-OCRv6_rec_small.onnx"):
    ort.InferenceSession(str(models / name), options, providers=["CPUExecutionProvider"])
PY
}

if [ -x "$current/bin/python" ] && verify_runtime "$current/bin/python"; then
  printf '本机 OCR 环境可用 %s\n' "$current/bin/python"
  exit 0
fi

mkdir -p "$runtime_dir"
release=$(mktemp -d "$runtime_dir/rapidocr-build.XXXXXXXX")
# venv 的启动脚本包含创建时的绝对路径；发布时只替换入口链接。
trap 'if [ ! -f "$release/.complete" ]; then rm -rf -- "$release"; fi' EXIT
trap 'exit 1' HUP INT TERM
python3.12 -m venv "$release"
"$release/bin/python" -I -m pip install --disable-pip-version-check --no-cache-dir --only-binary=:all: \
  'rapidocr==3.10.0' 'onnxruntime==1.32.0'
verify_runtime "$release/bin/python"
"$release/bin/python" -I - "$release" "$current" <<'PY'
import os
from pathlib import Path
import sys

release, current = map(Path, sys.argv[1:])
link = release / ".publish"
link.symlink_to(release.name, target_is_directory=True)
# 先标记完整，避免信号恰好落在发布之后而清理正在使用的环境。
marker = release / ".complete"
marker.touch()
try:
    os.replace(link, current)
except OSError:
    marker.unlink()
    raise
PY
printf '本机 OCR 已就绪 %s\n' "$current/bin/python"

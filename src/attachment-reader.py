"""Parse a single staged file. All archive members stay in memory until bounded."""
import json
import os
from functools import lru_cache
from pathlib import Path
import posixpath
import subprocess
import sys
from urllib.parse import unquote
import xml.etree.ElementTree as ET
from zipfile import ZipFile

LIMIT = 20 * 1024 * 1024
NATIVE = Path(__file__).with_name("attachment-vision.jxa")
NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

# 系统 Python 仍是桌面入口。私有环境由安装器原子发布，一个附件只切换一次解释器。
PRIVATE_PYTHON = NATIVE.parent.parent / ".runtime" / "rapidocr" / "bin" / "python"
PRIVATE_FLAG = "--localagent-private-ocr"


@lru_cache(maxsize=1)
def rapid_engine():
    if sys.argv[1:2] != [PRIVATE_FLAG]:
        return None
    try:
        import cv2
        import rapidocr
        models = Path(rapidocr.__file__).parent / "models"
        paths = {
            "Det.model_path": models / "PP-OCRv6_det_small.onnx",
            "Rec.model_path": models / "PP-OCRv6_rec_small.onnx",
            "Cls.model_path": models / "ch_ppocr_mobile_v2.0_cls_mobile.onnx",
        }
        # 显式使用随安装包提供的权重；缺失时交给本机备用引擎。
        if not all(path.is_file() for path in paths.values()):
            return None
        cv2.setNumThreads(2)
        return rapidocr.RapidOCR(params={
            **{key: str(path) for key, path in paths.items()},
            "EngineConfig.onnxruntime.intra_op_num_threads": 2,
            "EngineConfig.onnxruntime.inter_op_num_threads": 1,
            "Global.log_level": "error",
        })
    except Exception:
        # 本地 OCR 是可选依赖。安装损坏时该附件只尝试初始化一次。
        return None


def native(*args):
    if sys.platform != "darwin":
        raise ValueError("此系统缺少 macOS 图像识别或 PDF 阅读服务")
    try:
        proc = subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", str(NATIVE), *args],
                              capture_output=True, timeout=50, check=False)
    except subprocess.TimeoutExpired:
        raise ValueError("系统读取超时，请重试")
    if proc.returncode:
        msg = proc.stderr.decode(errors="replace").split("Error: ")[-1].strip()
        raise ValueError(msg[:175] or "系统读取失败")
    return json.loads(proc.stdout)


def image_result(path, fid, label):
    engine = rapid_engine()
    if engine is not None:
        try:
            output = engine(str(path))
            text = "\n".join(output.txts or ()).strip()
            if text:
                return {"id": fid, "label": label, "status": "ready", "text": text}
        except Exception:
            # 空检测、损坏图或者不支持的图像格式都允许 Vision 单独重读该图。
            pass
    try:
        return native("image", str(path), fid, label)
    except (ValueError, OSError) as exc:
        return {"id": fid, "label": label, "status": "failed", "error": str(exc)}


def xml(blob):
    if b"<!DOCTYPE" in blob.upper() or b"<!ENTITY" in blob.upper():
        raise ValueError("该文件包含不支持的 XML 声明")
    return ET.fromstring(blob)


def visual_reader(directory, prefer_original):
    """Stage decodable originals. OCR runs only when the caller needs a transcription."""
    retained = 0

    def read_image(path, fid, label):
        nonlocal retained
        size = path.stat().st_size
        with path.open("rb") as source:
            prefix = source.read(16)
        mime = None
        if prefix.startswith(b"\x89PNG\r\n\x1a\n"):
            mime = "image/png"
        elif prefix.startswith(b"\xff\xd8\xff"):
            mime = "image/jpeg"
        elif prefix.startswith(b"RIFF") and prefix[8:12] == b"WEBP":
            mime = "image/webp"
        elif prefix.startswith((b"GIF87a", b"GIF89a")):
            mime = "image/gif"
        if not mime or size > LIMIT or size + retained > 64 * 1024 * 1024:
            if not prefer_original:
                return image_result(path, fid, label)
            # 原图准备失败不能冒充模型识读，也不应触发本机 OCR。
            reason = "原图格式不受支持" if not mime else "原图超过读取限额"
            return {"id": fid, "label": label, "status": "failed", "error": reason}
        result = ({"id": fid, "label": label, "status": "original"} if prefer_original
                  else image_result(path, fid, label))
        if result["status"] != "ready":
            # 未经 OCR 的文件也要能解码；坏文件不能因扩展名正确而送进模型。
            try:
                from PIL import Image
            except ImportError:
                try:
                    valid = native("image-readable", str(path))
                except (ValueError, OSError):
                    valid = False
            else:
                try:
                    with Image.open(path) as raster:
                        raster.load()
                    valid = True
                except (OSError, ValueError, Image.DecompressionBombError):
                    valid = False
            if not valid:
                return ({"id": fid, "label": label, "status": "failed", "error": "无法解码原图"}
                        if prefer_original else result)
        os.link(path, directory / (fid + ".asset"))
        retained += size
        return {**result, "assetMime": mime}

    return read_image


def word(path, selected, read_image):
    with ZipFile(path) as z:
        entries = z.infolist()
        if len(entries) > 4096 or sum(f.file_size for f in entries) > 80 * 1024 * 1024:
            raise ValueError("Word 解压内容过大，请分拆后添加")
        def read(part):
            if z.getinfo(part).file_size > LIMIT:
                raise ValueError("文档部件过大")
            return z.read(part)
        doc = xml(read("word/document.xml"))
        rp = "word/_rels/document.xml.rels"
        rels = {r.get("Id"): r for r in xml(read(rp))} if rp in z.namelist() else {}
        body = doc.find(".//{%s}body" % NS)
        if body is None:
            raise ValueError("Word 缺少正文")
        # 图片次序来自正文的关系引用。保留表格里的图片、外部引用和读取失败的位置。
        pictures = {}
        def figure(rel):
            if rel in pictures:
                return pictures[rel][1]
            fid = "figure-" + str(len(pictures) + 1)
            label = "图 " + str(len(pictures) + 1)
            pictures[rel] = (fid, label)
            return label
        def name(node):
            return node.tag.rsplit("}", 1)[-1]
        tables = []
        def content(node):
            tag = name(node)
            if tag in ("del", "moveFrom", "instrText", "Fallback"):
                return ""
            if tag == "AlternateContent":
                child = next(iter(node), None)
                return content(child) if child is not None else ""
            if tag == "t":
                return node.text or ""
            if tag in ("br", "cr"): return "\n"
            if tag == "tab": return "\t"
            if tag in ("blip", "imagedata"):
                rel = next((node.get("{%s}%s" % (R,key)) for key in ("embed","link","id") if node.get("{%s}%s" % (R,key))), None)
                return "[" + figure(rel) + "]" if rel else ""
            if tag == "tbl":
                tables.append(True)
                rows = []
                for row in node.findall("{%s}tr" % NS):
                    cells = [content(cell).strip().replace("\n"," / ").replace("|","\\|")
                             for cell in row.findall("{%s}tc" % NS)]
                    rows.append(" | ".join(cells))
                return "\n" + "\n".join(rows) + "\n"
            result = "".join(content(child) for child in node)
            return result + "\n" if tag == "p" else result

        text = content(body).strip()
        images = []
        if len(pictures)>80 or len(text)>180000:
            raise ValueError("附件正文或图片数量超出单次读取范围，请分拆后添加")
        for rel_id, (fid,label) in pictures.items():
            if selected and fid != selected: continue
            try:
                rel = rels.get(rel_id)
                if rel is None or rel.get("TargetMode") == "External":
                    raise ValueError("图片未内嵌在文档中")
                target = unquote(rel.get("Target", ""))
                part = posixpath.normpath(posixpath.join("word",target)) if not target.startswith("/") else posixpath.normpath(target.lstrip("/"))
                blob = read(part)
                target_path = path.parent / (fid + ".image")
                target_path.write_bytes(blob)
                try:
                    image = read_image(target_path, fid, label)
                finally:
                    target_path.unlink(missing_ok=True)
            except (ValueError, KeyError, OSError) as exc:
                image = {"id":fid,"label":label,"status":"failed","error":"未能读取内嵌图片：" + str(exc)[:150]}
            if selected: return {"image":image}
            images.append(image)
        if selected: raise ValueError("找不到该图")
        return {"text":text,"images":images,"tableCount":len(tables)}


def main():
    private = sys.argv[1:2] == [PRIVATE_FLAG]
    if not private and PRIVATE_PYTHON.is_file():
        try:
            os.execv(str(PRIVATE_PYTHON), [
                str(PRIVATE_PYTHON), "-I", "-B", __file__, PRIVATE_FLAG, *sys.argv[1:],
            ])
        except OSError:
            pass  # 私有解释器不可用时继续使用系统读取服务。
    args = sys.argv[2:] if private else sys.argv[1:]
    kind, raw_path, selected = args[:3]
    path = Path(raw_path)
    read_image = (visual_reader(path.parent, "--prefer-original" in args[3:])
                  if "--retain-images" in args[3:] else image_result)
    if kind == "word": return word(path, selected, read_image)
    if kind == "pdf":
        # -I 忽略用户级 Python 路径，从应用自己的源码目录载入 PDFKit 接线。
        sys.dont_write_bytecode = True
        sys.path.insert(0, str(NATIVE.parent.resolve()))
        from attachment_pdf import read_pdf
        return read_pdf(path, selected, native, read_image)
    if kind == "image":
        if selected not in ("","figure-1"): raise ValueError("找不到该图")
        image = read_image(path, "figure-1", "图片")
        return {"image":image} if selected else {"text":"","images":[image],"tableCount":0}
    raise ValueError("不支持的附件类型")


if __name__ == "__main__":
    try:
        print(json.dumps(main(),ensure_ascii=False))
    except Exception as exc:
        # stdout 只传结构化失败信息，避免把系统命令或原始附件写入日志。
        print(json.dumps({"error":str(exc)[:200]},ensure_ascii=False))

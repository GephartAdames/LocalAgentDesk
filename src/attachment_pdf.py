"""Use PDFKit for text and page rendering, then the attachment reader for OCR."""
from pathlib import Path
from tempfile import TemporaryDirectory


def read_pdf(path, selected, native, image_result):
    pages = native("pdf-pages", str(path), selected)
    text = pages["text"]
    images = []
    chars = len(text.encode("utf-16-le")) // 2
    if chars > 180_000:
        raise ValueError("可读内容过长，请拆分后添加")
    if pages["scans"]:
        # 只留当前一页的渲染文件，大型扫描件无需同时落盘上百张图片。
        with TemporaryDirectory(dir=path.parent) as staging:
            raster = Path(staging) / "page.png"
            for number in pages["scans"]:
                fid = "page-" + str(number)
                label = "第 " + str(number) + " 页"
                try:
                    native("pdf-raster", str(path), str(number), str(raster))
                    result = image_result(raster, fid, label)
                except (ValueError, OSError) as exc:
                    result = {"id": fid, "label": label, "status": "failed",
                              "error": "无法读取扫描页：" + str(exc)[:150]}
                finally:
                    raster.unlink(missing_ok=True)
                chars += len(result.get("text", "").encode("utf-16-le")) // 2
                if chars > 180_000:
                    raise ValueError("可读内容过长，请拆分后添加")
                if selected:
                    return {"image": result}
                images.append(result)
    return {"text": text, "images": images, "tableCount": 0}

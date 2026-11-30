在已重置且无并发下单的订单测试环境，匿名 GET /api/products/SKU-LOW 应返回 HTTP 200，响应 data.sku 为字符串 SKU-LOW，data.stock 为数字 2。
在同一初始环境，匿名 GET /api/products/SKU-NONE 应返回 HTTP 200，响应 data.sku 为字符串 SKU-NONE，data.stock 为数字 0。

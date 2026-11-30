# 订单应用需求（版本 1.4.0）

## 下单流程

- R-STOCK-ENOUGH：商品库存充足时，提交订单必须成功并返回订单号与总金额，总金额等于单价乘以数量。
- R-STOCK-INSUFFICIENT：商品库存不足时，下单必须被拒绝，接口返回 HTTP 409 与业务码 INSUFFICIENT_STOCK，且不得创建订单。
- R-ZERO-STOCK：库存为 0 的商品不得下单，返回与库存不足相同的 409 INSUFFICIENT_STOCK。
- R-STOCK-PARTIAL：库存大于 0 但小于下单数量，同样属于库存不足，必须返回 HTTP 409 与业务码 INSUFFICIENT_STOCK，且不得创建订单、不得把库存改为 0。
- R-QUANTITY-POSITIVE：下单数量必须是正整数；数量小于 1 或非整数时必须返回 HTTP 400 与业务码 INVALID_QUANTITY。
- R-CAPTCHA-REQUIRED：下单必须携带有效的短信验证码；验证码无效时返回 HTTP 400 与业务码 CAPTCHA_REQUIRED。

## 鉴权与权限

- R-AUTH-REQUIRED：未登录调用下单接口必须返回 HTTP 401 与业务码 UNAUTHORIZED。
- R-LOGIN-INVALID：用户名或密码错误时登录返回业务码 LOGIN_FAILED，不得返回 token。
- R-ADMIN-DELETE：只有管理员（role=admin）可以删除订单；普通用户删除订单必须返回 HTTP 403 与业务码 FORBIDDEN。

## 状态与数据

- R-ORDER-QUERY：创建成功的订单可以通过 GET /api/orders/{id} 查询，返回同一订单号。
- R-NO-DUPLICATE：相同 Idempotency-Key 的重复下单请求不得创建第二笔订单；第二次请求必须返回与第一次相同的订单号（data.id），不得返回新订单。

## 页面行为

- R-UI-LOGIN：未登录访问 /orders 必须跳转到 /login。
- R-UI-ORDER-FORM：登录后 /orders 页面必须显示商品选择、数量输入、短信验证码输入与提交按钮。
- R-UI-RESULT：下单结果必须显示在 data-testid=result 区域，失败时显示失败原因。

## 环境

- 应用地址由任务环境配置提供；短信验证码通过发送验证码接口返回的提示交给人工读取。
- 测试账号：buyer/buyer-pass（普通用户）、admin/admin-pass（管理员）。

## 接口约定（供用例设计）

- 登录：POST /login，JSON 体 {username, password}；成功返回 {code:"OK", token}（token 在响应顶层，不在 data 下），通过 Authorization: Bearer <token> 使用。
- 发送短信验证码：POST /api/captcha/send，携带 Authorization；返回 data.requestId 与顶层 hint。hint 是给人工读取的提示文本，其具体内容不构成可断言契约（只需非空）。
- 下单：POST /api/orders，JSON 体 {sku, quantity, captcha}，携带 Authorization 与可选 Idempotency-Key 头；成功返回 data.id 与 data.total。
- 查询订单：GET /api/orders/{id}，携带 Authorization。
- 删除订单：DELETE /api/orders/{id}，仅管理员。
- 商品列表：GET /api/products，返回 data[] 数组，元素含 sku、name、price、stock。
- 初始商品数据：SKU-RICH（库存 50，单价 100）、SKU-LOW（库存 2，单价 250）、SKU-NONE（库存 0，单价 80）。测试数据以接口实测为准，不得假设固定下标。
- 页面：/login 为登录页；/orders 为下单页，商品下拉框 data-testid=sku，数量输入 data-testid=quantity，验证码输入 data-testid=captcha，提交按钮 data-testid=submit-order，结果区域 data-testid=result，登录按钮 data-testid=login-submit。

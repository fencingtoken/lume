import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const data = await page.evaluate(() => {
  const content = document.querySelector(".md-content");
  if (!content) return { error: "no md-content" };
  const wrap = document.createElement("div");
  wrap.className = "md-table-wrap";
  wrap.innerHTML = `<table class="md-table"><thead><tr><th>code</th><th>HTTP</th><th>何时出现</th><th>附加头</th></tr></thead><tbody>
  <tr><td><code>ROUTE_NOT_FOUND</code></td><td>404</td><td>没有路由匹配，这是一段比较长的说明文本需要换行显示看看列宽分配</td><td></td></tr>
  <tr><td><code>METHOD_NOT_ALLOWED</code></td><td>405</td><td>路径匹配但方法不允许，这里再补一点长文字测试</td><td><code>Allow</code></td></tr>
  <tr><td><code>UNAUTHORIZED</code></td><td>401</td><td>鉴权失败在访问日志 gateway_errors_total 中的代码；响应体使用后端兼容格式</td><td></td></tr>
  </tbody></table>`;
  content.appendChild(wrap);
  const table = wrap.querySelector("table");
  const widths = Array.from(table.querySelectorAll("thead th")).map((th) => ({ text: th.textContent, w: Math.round(th.getBoundingClientRect().width), h: Math.round(th.getBoundingClientRect().height) }));
  return { tableWidth: Math.round(table.getBoundingClientRect().width), wrapWidth: Math.round(wrap.getBoundingClientRect().width), widths };
});
console.log(JSON.stringify(data));
await page.screenshot({ path: ".screenshots/probe-table-layout.png" });
await browser.close();

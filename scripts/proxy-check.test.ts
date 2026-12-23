import { describe, expect, test } from "bun:test";
import { documentedConfig, onLoopback } from "./proxy-check.ts";

const repo = `${import.meta.dir}/..`;

describe("the reverse proxy page's configurations", () => {
  test("the page's files are read as written: the Caddyfile with its snippet, Nginx's with its server block", async () => {
    const caddy = await documentedConfig("caddy");
    expect(caddy).toStartWith("{\n\tservers {");
    expect(caddy).toContain("raaqeb.example.com {\n\timport raaqeb\n}");
    const nginx = await documentedConfig("nginx");
    expect(nginx).toStartWith("map $request_method");
    expect(nginx).toContain("listen 443 ssl;");
    expect(nginx).toEndWith("}\n");
  });

  test("run on loopback with nothing changed but where they listen and where Raaqeb is", async () => {
    const caddy = await documentedConfig("caddy");
    const local = onLoopback("caddy", caddy, 4000, 5000);
    expect(local).toContain("http://127.0.0.1:4000 {");
    expect(local).not.toContain("127.0.0.1:3000");
    expect(
      local
        .replace("\tadmin off\n\tauto_https off\n", "")
        .replace("http://127.0.0.1:4000 {", "raaqeb.example.com {")
        .replaceAll("127.0.0.1:5000", "127.0.0.1:3000")
    ).toBe(caddy);
    const nginx = await documentedConfig("nginx");
    expect(
      onLoopback("nginx", nginx, 4000, 5000)
        .replace("listen 127.0.0.1:4000;", "listen 443 ssl;")
        .replaceAll("127.0.0.1:5000", "127.0.0.1:3000")
    ).toBe(nginx);
  });

  test("the compose file's Caddyfile holds the page's timeouts and its snippet, with Raaqeb's container name", async () => {
    const page = (await documentedConfig("caddy")).replaceAll(
      "127.0.0.1:3000",
      "raaqeb:3000"
    );
    const shipped = await Bun.file(`${repo}/deploy/Caddyfile`).text();
    const timeouts = page.slice(
      page.indexOf("\tservers {"),
      page.indexOf("\n}\n")
    );
    const snippet = page.slice(
      page.indexOf("(raaqeb) {"),
      page.indexOf("raaqeb.example.com {")
    );
    expect(timeouts).toContain("read_body_idle");
    expect(snippet).toContain("request_buffers");
    expect(shipped).toContain(timeouts);
    expect(shipped).toContain(snippet);
  });
});
